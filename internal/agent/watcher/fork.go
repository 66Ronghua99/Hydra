package watcher

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

type derivedSessionStateOpts struct {
	agentType          string
	sessionID          string
	projectPath        string
	title              string
	historyPrefixJSON  string
	pendingContextSeed bool
	inheritFlags       bool
	parent             *store.SessionState
	cfgState           *protocol.SessionConfigState
}

func buildDerivedSessionState(opts derivedSessionStateOpts) store.SessionState {
	st := store.SessionState{
		AgentType:          opts.agentType,
		SessionID:          opts.sessionID,
		EverRemote:         true,
		CreatedRemotely:    true,
		LastOrigin:         "remote",
		HistoryPrefixJSON:  opts.historyPrefixJSON,
		PendingContextSeed: opts.pendingContextSeed,
		SeededProjectPath:  opts.projectPath,
		SeededTitle:        opts.title,
		ParserVersion:      clidesc.ParserVersion(opts.agentType),
	}
	if opts.parent != nil {
		if opts.inheritFlags {
			st.Pinned = opts.parent.Pinned
			st.Watched = opts.parent.Watched
		}
		st.PermissionMode = opts.parent.PermissionMode
		st.Model = opts.parent.Model
		st.Effort = opts.parent.Effort
		st.AgentMode = opts.parent.AgentMode
		if opts.parent.ParserVersion > st.ParserVersion {
			st.ParserVersion = opts.parent.ParserVersion
		}
	}
	if opts.cfgState != nil {
		if opts.cfgState.PermissionMode != "" {
			st.PermissionMode = opts.cfgState.PermissionMode
		}
		if opts.cfgState.CurrentModel != "" {
			st.Model = opts.cfgState.CurrentModel
		}
		if opts.cfgState.CurrentEffort != "" {
			st.Effort = opts.cfgState.CurrentEffort
		}
		if opts.cfgState.CurrentAgentMode != "" {
			st.AgentMode = opts.cfgState.CurrentAgentMode
		}
	}
	return st
}

// ForkSession branches a new independent session from either the current end (native thread/fork or ACP session/fork)
// or an earlier historical message (Codex native lastTurnId, or ACP context-seeded new session keeping original intact).
func (m *Manager) ForkSession(ctx context.Context, req protocol.ForkSessionPayload) (*protocol.ForkSessionResponse, *protocol.RPCError) {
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
	rt := m.runtimeMgr()
	if rt == nil || !rt.HasNativeDriver(agentType) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "fork requires native interactive runtime"}
	}

	allMsgs, err := m.readFullDisplayMessages(agentType, sessionID, cs, st, true)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	var latestSeq int64
	if len(allMsgs) > 0 {
		latestSeq = allMsgs[len(allMsgs)-1].Seq
	}
	atSeq := req.AtSeq
	midHistory := atSeq > 0 && latestSeq > 0 && atSeq < latestSeq

	var targetTurnID string
	userTurnIdx := -1
	if midHistory {
		targetMsg, ordinal := findUserTurnOrdinal(allMsgs, atSeq)
		if targetMsg == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "at_seq not found in session"}
		}
		targetTurnID = targetMsg.TurnID
		userTurnIdx = ordinal
	}

	baseTitle := strings.TrimSpace(cs.rec.Title)
	if st != nil && strings.TrimSpace(st.SeededTitle) != "" {
		baseTitle = strings.TrimSpace(st.SeededTitle)
	}
	if baseTitle == "" {
		baseTitle = sessionID
	}
	forkTitle := baseTitle
	if !strings.HasPrefix(forkTitle, "Fork: ") {
		forkTitle = "Fork: " + forkTitle
	}

	// Attempt native driver fork first (Codex tail/mid-history, ACP tail).
	// For external isolated sessions (e.g. Orca agy-sessions), use the context-seeded fork path
	// so explicit forks land cleanly in Hydra's default CLI data dir without stranding an isolated subprocess.
	var newID string
	var native bool
	if cs.rec.AppDataDir == "" {
		newID, native, rpcErr = rt.ForkSession(ctx, agentType, sessionID, cs.rec.ProjectPath, targetTurnID, userTurnIdx, midHistory)
		if rpcErr != nil {
			return nil, rpcErr
		}
	}

	if native && newID != "" {
		return m.forkSessionNative(ctx, agentType, sessionID, newID, forkTitle, cs, st, atSeq, midHistory)
	}

	return m.forkSessionSeeded(ctx, rt, agentType, sessionID, forkTitle, cs, st, allMsgs, atSeq, latestSeq)
}

func (m *Manager) forkSessionNative(
	ctx context.Context,
	agentType, sessionID, newID, forkTitle string,
	cs cachedSession,
	st *store.SessionState,
	atSeq int64,
	midHistory bool,
) (*protocol.ForkSessionResponse, *protocol.RPCError) {
	historyPrefix := ""
	if st != nil {
		historyPrefix = st.HistoryPrefixJSON
	}
	newState := buildDerivedSessionState(derivedSessionStateOpts{
		agentType:         agentType,
		sessionID:         newID,
		projectPath:       cs.rec.ProjectPath,
		title:             forkTitle,
		historyPrefixJSON: historyPrefix,
		parent:            st,
	})
	if m.state != nil {
		_ = m.state.SaveReboundSession(newState)
		maxCPSeq := int64(0)
		if midHistory {
			maxCPSeq = atSeq
		}
		if copied, err := m.state.CopyCheckpoints(agentType, sessionID, newID, "cp-fk-"+uuid.NewString()[:8], maxCPSeq); err == nil {
			m.pinCopiedCheckpointRefs(ctx, cs.rec.ProjectPath, copied)
		}
	}

	// Rescan to pick up native forked transcript file if immediately written.
	m.scanAll(ctx, false)
	newKey := m.runs.Key(agentType, newID)
	m.mu.RLock()
	forkCS, exists := m.sessions[newKey]
	m.mu.RUnlock()
	if !exists {
		forkCS = m.syntheticCachedSession(newState)
		forkCS.rec.UpdatedAt = m.now().Unix()
		m.mu.Lock()
		m.sessions[newKey] = forkCS
		m.mu.Unlock()
	}
	summary := m.buildSummary(forkCS, &newState)
	m.emitSessionUpdated(ctx, forkCS, &newState)
	m.recordAudit("fork_session", "ok", fmt.Sprintf("agent=%s src=%s new=%s native=true at_seq=%d", agentType, sessionID, newID, atSeq))
	return &protocol.ForkSessionResponse{
		OK:      true,
		Native:  true,
		Summary: summary,
	}, nil
}

// forkSessionSeeded handles ACP mid-history fork by creating a fresh session seeded with 1..at_seq (keeping S1 visible).
func (m *Manager) forkSessionSeeded(
	ctx context.Context,
	rt RuntimeCoordinator,
	agentType, sessionID, forkTitle string,
	cs cachedSession,
	st *store.SessionState,
	allMsgs []protocol.ContentMessage,
	atSeq, latestSeq int64,
) (*protocol.ForkSessionResponse, *protocol.RPCError) {
	effectivePatch := mergeInheritedConfigPatch(st, runtime.ConfigPatch{})
	newID, cfgState, rpcErr := rt.OpenNewEmptySession(ctx, agentType, cs.rec.ProjectPath, effectivePatch)
	if rpcErr != nil {
		return nil, rpcErr
	}

	cutoff := atSeq
	if cutoff <= 0 {
		cutoff = latestSeq
	}
	prefix := make([]protocol.ContentMessage, 0, len(allMsgs))
	for _, msg := range allMsgs {
		if cutoff == 0 || msg.Seq <= cutoff {
			prefix = append(prefix, msg)
		}
	}

	newState := buildDerivedSessionState(derivedSessionStateOpts{
		agentType:          agentType,
		sessionID:          newID,
		projectPath:        cs.rec.ProjectPath,
		title:              forkTitle,
		historyPrefixJSON:  marshalHistoryPrefix(prefix),
		pendingContextSeed: len(prefix) > 0,
		parent:             st,
		cfgState:           cfgState,
	})
	if m.state != nil {
		if err := m.state.SaveReboundSession(newState); err != nil {
			rt.CloseSession(ctx, agentType, newID)
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		if copied, err := m.state.CopyCheckpoints(agentType, sessionID, newID, "cp-fk-"+uuid.NewString()[:8], cutoff); err == nil {
			m.pinCopiedCheckpointRefs(ctx, cs.rec.ProjectPath, copied)
		}
	}

	forkCS := m.syntheticCachedSession(newState)
	forkCS.rec.UpdatedAt = m.now().Unix()
	m.mu.Lock()
	m.sessions[m.runs.Key(agentType, newID)] = forkCS
	m.mu.Unlock()

	summary := m.buildSummary(forkCS, &newState)
	m.emitSessionUpdated(ctx, forkCS, &newState)
	m.recordAudit("fork_session", "ok", fmt.Sprintf("agent=%s src=%s new=%s native=false at_seq=%d", agentType, sessionID, newID, atSeq))
	return &protocol.ForkSessionResponse{
		OK:      true,
		Native:  false,
		Summary: summary,
	}, nil
}
