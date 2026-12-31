package watcher

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/checkpoint"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

// SetCheckpoints wires the optional Shadow Git workspace checkpoint manager.
func (m *Manager) SetCheckpoints(cp *checkpoint.Manager) {
	m.mu.Lock()
	m.checkpoints = cp
	m.mu.Unlock()
}

func (m *Manager) checkpointMgr() *checkpoint.Manager {
	m.mu.RLock()
	cp := m.checkpoints
	m.mu.RUnlock()
	return cp
}

// matchPreTurnCheckpointForMessage resolves the newest pre_turn checkpoint matching msg.
// When both message and checkpoint carry non-empty turn_id, matching requires exact turn_id
// equality (preventing misaligned restores after parser-filter seq shifts). It falls back to
// user_msg_seq only when turn_id is absent on either side, and ignores out-of-range seqs.
func matchPreTurnCheckpointForMessage(msg protocol.ContentMessage, cps []store.SessionCheckpoint) *store.SessionCheckpoint {
	if msg.Role != "user" || len(cps) == 0 {
		return nil
	}
	msgTurnID := strings.TrimSpace(msg.TurnID)
	if msgTurnID != "" {
		for i := range cps {
			if strings.TrimSpace(cps[i].TurnID) == msgTurnID {
				return &cps[i]
			}
		}
	}
	if msg.Seq <= 0 {
		return nil
	}
	for i := range cps {
		cpTurnID := strings.TrimSpace(cps[i].TurnID)
		if msgTurnID != "" && cpTurnID != "" {
			continue
		}
		if cps[i].UserMsgSeq > 0 && cps[i].UserMsgSeq == msg.Seq {
			return &cps[i]
		}
	}
	return nil
}

func (m *Manager) findPreTurnCheckpointForMessage(agentType, sessionID string, targetMsg *protocol.ContentMessage, targetSeq int64) (*store.SessionCheckpoint, error) {
	if m.state == nil {
		return nil, nil
	}
	if targetMsg != nil {
		cps, err := m.state.ListPreTurnCheckpoints(agentType, sessionID)
		if err != nil {
			return nil, err
		}
		return matchPreTurnCheckpointForMessage(*targetMsg, cps), nil
	}
	if targetSeq <= 0 {
		return nil, nil
	}
	return m.state.FindPreTurnCheckpoint(agentType, sessionID, targetSeq)
}

// capturePreTurnCheckpoint takes a best-effort Shadow Git workspace snapshot right before sending a prompt.
// Never fails the prompt if checkpoints are disabled or guardrails skip snapshotting.
func (m *Manager) capturePreTurnCheckpoint(ctx context.Context, agentType, sessionID, projectPath string, nextUserSeq int64) string {
	cpMgr := m.checkpointMgr()
	if cpMgr == nil || !cpMgr.Enabled() || m.state == nil || nextUserSeq <= 0 {
		return ""
	}
	cpID := "cp-" + uuid.NewString()
	treeSHA, unavailable, err := cpMgr.Capture(ctx, projectPath, cpID)
	if err != nil || unavailable != "" || treeSHA == "" {
		return ""
	}
	if err := m.state.SaveCheckpoint(store.SessionCheckpoint{
		ID:          cpID,
		AgentType:   agentType,
		SessionID:   sessionID,
		UserMsgSeq:  nextUserSeq,
		ProjectPath: projectPath,
		TreeSHA:     treeSHA,
		Kind:        "pre_turn",
		CreatedAt:   m.now().Unix(),
	}); err != nil {
		cpMgr.DeleteRefs(ctx, projectPath, []string{cpID})
		return ""
	}
	maxKeep := m.currentConfig().EffectiveCheckpoints().MaxPerSession
	if pruned, err := m.state.PruneOldCheckpoints(agentType, sessionID, maxKeep); err == nil && len(pruned) > 0 {
		cpMgr.DeleteRefs(ctx, projectPath, pruned)
	}
	return cpID
}

// CheckpointDiff previews the file changes that restoring the pre_turn workspace snapshot for targetSeq would make.
func (m *Manager) CheckpointDiff(ctx context.Context, agentType, sessionID string, targetSeq int64) (*protocol.CheckpointDiffResponse, *protocol.RPCError) {
	cs, st, rpcErr := m.lookupSessionForAction(agentType, sessionID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	cpMgr := m.checkpointMgr()
	if cpMgr == nil || !cpMgr.Enabled() {
		return &protocol.CheckpointDiffResponse{
			Available: false,
			Reason:    "Workspace checkpoints are disabled on this machine",
			Files:     []protocol.CheckpointFileChange{},
		}, nil
	}
	if m.state == nil || targetSeq <= 0 {
		return &protocol.CheckpointDiffResponse{
			Available: false,
			Reason:    "No workspace checkpoint recorded for this turn",
			Files:     []protocol.CheckpointFileChange{},
		}, nil
	}
	var targetMsg *protocol.ContentMessage
	if allMsgs, err := m.readFullDisplayMessages(agentType, sessionID, cs, st, false); err == nil && len(allMsgs) > 0 {
		targetMsg, _ = findUserTurnOrdinal(allMsgs, targetSeq)
		if targetMsg == nil || targetMsg.Role != "user" {
			return &protocol.CheckpointDiffResponse{
				Available: false,
				Reason:    "No workspace checkpoint recorded for this turn",
				Files:     []protocol.CheckpointFileChange{},
			}, nil
		}
	}
	cp, err := m.findPreTurnCheckpointForMessage(agentType, sessionID, targetMsg, targetSeq)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if cp == nil {
		return &protocol.CheckpointDiffResponse{
			Available: false,
			Reason:    "No workspace checkpoint recorded for this turn",
			Files:     []protocol.CheckpointFileChange{},
		}, nil
	}
	diffResp, err := cpMgr.DiffToWorkingTree(ctx, cs.rec.ProjectPath, cp.TreeSHA)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if diffResp.Files == nil {
		diffResp.Files = []protocol.CheckpointFileChange{}
	}
	return diffResp, nil
}

func (m *Manager) pinCopiedCheckpointRefs(ctx context.Context, projectPath string, copied []store.SessionCheckpoint) {
	cpMgr := m.checkpointMgr()
	if cpMgr == nil || len(copied) == 0 {
		return
	}
	refs := make(map[string]string, len(copied))
	for _, cp := range copied {
		refs[cp.ID] = cp.TreeSHA
	}
	cpMgr.PinRefs(ctx, projectPath, refs)
}

func (m *Manager) undoWorkspaceRestore(ctx context.Context, agentType, sessionID string, cs cachedSession, cpID string) (*protocol.RewindSessionResponse, *protocol.RPCError) {
	cpMgr := m.checkpointMgr()
	if cpMgr == nil || !cpMgr.Enabled() || m.state == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "workspace checkpoints are not enabled"}
	}
	cp, err := m.state.GetCheckpointByID(cpID)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if cp == nil || cp.AgentType != agentType || cp.SessionID != sessionID {
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "checkpoint not found for session"}
	}
	undoID := "cp-" + uuid.NewString()
	preSHA, _, err := cpMgr.Restore(ctx, cs.rec.ProjectPath, cp.TreeSHA, undoID)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	_ = m.state.SaveCheckpoint(store.SessionCheckpoint{
		ID:          undoID,
		AgentType:   agentType,
		SessionID:   sessionID,
		ProjectPath: cs.rec.ProjectPath,
		TreeSHA:     preSHA,
		Kind:        "pre_restore",
		CreatedAt:   m.now().Unix(),
	})
	m.clearPromptQueue(ctx, agentType, sessionID)
	m.recordAudit("rewind_workspace_undo", "ok", fmt.Sprintf("agent=%s session=%s checkpoint=%s", agentType, sessionID, cpID))
	summary := m.buildSummary(cs, nil)
	return &protocol.RewindSessionResponse{
		OK:                     true,
		SessionID:              sessionID,
		WorkspaceRestored:      true,
		PreRestoreCheckpointID: undoID,
		Summary:                &summary,
	}, nil
}

func (m *Manager) restoreWorkspaceForRewind(
	ctx context.Context,
	agentType, sessionID string,
	cs cachedSession,
	targetMsg *protocol.ContentMessage,
	targetSeq int64,
) (preRestoreID string, rollback func(), rpcErr *protocol.RPCError) {
	cpMgr := m.checkpointMgr()
	if cpMgr == nil || !cpMgr.Enabled() || m.state == nil {
		return "", nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "workspace checkpoints are not enabled"}
	}
	cp, err := m.findPreTurnCheckpointForMessage(agentType, sessionID, targetMsg, targetSeq)
	if err != nil {
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if cp == nil {
		return "", nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "no workspace checkpoint recorded for target message"}
	}
	candidateID := "cp-" + uuid.NewString()
	restoredPreSHA, _, err := cpMgr.Restore(ctx, cs.rec.ProjectPath, cp.TreeSHA, candidateID)
	if err != nil {
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if saveErr := m.state.SaveCheckpoint(store.SessionCheckpoint{
		ID:          candidateID,
		AgentType:   agentType,
		SessionID:   sessionID,
		ProjectPath: cs.rec.ProjectPath,
		TreeSHA:     restoredPreSHA,
		Kind:        "pre_restore",
		CreatedAt:   m.now().Unix(),
	}); saveErr == nil {
		preRestoreID = candidateID
	}
	rollback = func() {
		if restoredPreSHA == "" {
			return
		}
		if mgr := m.checkpointMgr(); mgr != nil {
			rollbackRef := "cp-rb-" + uuid.NewString()
			_, _, _ = mgr.Restore(ctx, cs.rec.ProjectPath, restoredPreSHA, rollbackRef)
			mgr.DeleteRefs(ctx, cs.rec.ProjectPath, []string{rollbackRef})
		}
	}
	return preRestoreID, rollback, nil
}
