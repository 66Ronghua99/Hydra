package runtime

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *CodexDriver) SendPrompt(ctx context.Context, sessionID string, input PromptInput, patch *ConfigPatch, policy config.CLIPolicy) error {
	if !input.HasContent() {
		return fmt.Errorf("prompt text or attachments required")
	}
	conn, releaseConn, err := d.acquireConnForThread(ctx, sessionID, policy)
	if err != nil {
		return err
	}
	defer releaseConn()

	d.mu.Lock()
	meta, ok := d.threads[sessionID]
	if !ok {
		d.mu.Unlock()
		return fmt.Errorf("codex thread %q not open", sessionID)
	}
	projectPath := meta.projectPath
	permMode := meta.permissionMode
	toolApprovalMode := meta.toolApprovalMode
	if toolApprovalMode == ToolApprovalNone && meta.autoApproveTools {
		toolApprovalMode = ToolApprovalAll
	}
	model := meta.config.CurrentModel
	effort := meta.config.CurrentEffort
	if patch != nil {
		if patch.PermissionMode != nil {
			permMode = normalizePermissionMode(*patch.PermissionMode, policy)
			if permMode == protocol.PermissionModeReadOnly ||
				(permMode == protocol.PermissionModeDefault && !patch.AutoApproveTools && patch.EffectiveToolApprovalMode() == ToolApprovalNone) {
				if toolApprovalMode != ToolApprovalDeny {
					toolApprovalMode = ToolApprovalNone
				}
			}
		}
		if m := patch.EffectiveToolApprovalMode(); m == ToolApprovalDeny {
			toolApprovalMode = ToolApprovalDeny
		} else if m != ToolApprovalNone && permMode != protocol.PermissionModeReadOnly {
			toolApprovalMode = m
		}
		if patch.Model != nil && strings.TrimSpace(*patch.Model) != "" {
			model = strings.TrimSpace(*patch.Model)
		}
		if patch.Effort != nil && strings.TrimSpace(*patch.Effort) != "" {
			effort = strings.TrimSpace(*patch.Effort)
		}
	}
	d.mu.Unlock()

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	// Handle Codex built-in slash RPC commands (/compact, /review).
	if cmdName, cmdArgs, isSlash := parseLeadingSlashCommand(input.Text); isSlash {
		switch strings.ToLower(cmdName) {
		case "compact":
			if cmdArgs != "" || len(input.Images) > 0 || len(input.Files) > 0 {
				return &protocol.RPCError{
					Code:    protocol.ErrBadRequest,
					Message: "/compact does not accept arguments or attachments in Codex",
				}
			}
			if err := d.callTurnStart(callCtx, conn, sessionID, "thread/compact/start", map[string]any{"threadId": sessionID}, nil); err != nil {
				return err
			}
			return nil
		case "review":
			if len(input.Images) > 0 || len(input.Files) > 0 {
				return &protocol.RPCError{
					Code:    protocol.ErrBadRequest,
					Message: "/review does not accept attachments in Codex",
				}
			}
			target := map[string]any{"type": "uncommittedChanges"}
			if cmdArgs != "" {
				target = map[string]any{
					"type":         "custom",
					"instructions": cmdArgs,
				}
			}
			var revRes struct {
				Turn struct {
					ID string `json:"id"`
				} `json:"turn"`
			}
			if err := d.callTurnStart(callCtx, conn, sessionID, "review/start", map[string]any{
				"threadId": sessionID,
				"delivery": "inline",
				"target":   target,
			}, &revRes); err != nil {
				return err
			}
			if revRes.Turn.ID != "" {
				d.setActiveTurnID(sessionID, revRes.Turn.ID)
			}
			return nil
		}
	}

	effectiveInput := input
	var matchedSkills []codexSkillEntry
	if mayReferenceCodexSkill(input.Text) {
		if byName, _, skErr := d.getProjectSkills(ctx, conn, projectPath); skErr == nil && len(byName) > 0 {
			effectiveInput.Text, matchedSkills = resolveCodexSkillsInText(input.Text, byName)
		}
	}

	approvalPolicy, _, sandboxPolicy := codexPolicyArgsForMode(permMode, policy.AllowFullAccess, toolApprovalMode)
	if patch != nil && len(patch.AdditionalDirs) > 0 && sandboxPolicy["type"] == "workspaceWrite" {
		roots := make([]string, len(patch.AdditionalDirs))
		copy(roots, patch.AdditionalDirs)
		sandboxPolicy["writableRoots"] = roots
	}
	params := map[string]any{
		"threadId":       sessionID,
		"input":          buildCodexInputItems(effectiveInput, matchedSkills),
		"approvalPolicy": approvalPolicy,
		"sandboxPolicy":  sandboxPolicy,
	}
	if model != "" {
		params["model"] = model
	}
	if effort != "" {
		params["effort"] = effort
	}

	var res struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if err := d.callTurnStart(callCtx, conn, sessionID, "turn/start", params, &res); err != nil {
		return err
	}

	if res.Turn.ID != "" {
		d.setActiveTurnID(sessionID, res.Turn.ID)
	}
	return nil
}

func (d *CodexDriver) callTurnStart(ctx context.Context, conn *jsonrpcConn, sessionID, method string, params any, out any) error {
	// Serialize markTurnStarting (UpsertSession) + stdin write against Detach() so we
	// never persist a phantom active_turn=true without writing the request to stdin.
	d.detachMu.RLock()
	if d.isDetached() || conn.IsDetached() {
		d.detachMu.RUnlock()
		return fmt.Errorf("codex %s: codex driver detached", method)
	}
	rpcID := conn.NextID()
	if !d.markTurnStarting(sessionID, rpcID) {
		d.detachMu.RUnlock()
		return fmt.Errorf("codex %s: codex thread %q not open", method, sessionID)
	}
	ch, cleanup, err := conn.sendRequestWithID(rpcID, method, params)
	if err != nil {
		if !conn.IsDetached() && !d.isDetached() {
			d.clearTurnStartingOnError(sessionID, rpcID)
		}
		d.detachMu.RUnlock()
		return fmt.Errorf("codex %s: %w", method, err)
	}
	d.detachMu.RUnlock()

	if err := conn.waitResponse(ctx, method, ch, cleanup, out); err != nil {
		if !conn.IsDetached() && !d.isDetached() {
			d.clearTurnStartingOnError(sessionID, rpcID)
		}
		return fmt.Errorf("codex %s: %w", method, err)
	}
	d.clearTurnStartRPCID(sessionID, rpcID)
	return nil
}

func (d *CodexDriver) markTurnStarting(threadID string, rpcID int64) bool {
	var prevCancel context.CancelFunc
	ok := false
	d.mu.Lock()
	if !d.detached {
		if cur, exists := d.threads[threadID]; exists {
			prevCancel = cur.turnStartCancel
			cur.turnStartCancel = nil
			cur.turnActive = true
			cur.activeTurnID = ""
			cur.turnStartRPCID = rpcID
			cur.pendingCancel = false
			cur.cancelledTurnID = ""
			cur.activeTurnSnapshot = nil
			ok = true
		}
	}
	d.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	if ok {
		d.syncLatestThreadMeta(threadID)
	}
	return ok
}

func (d *CodexDriver) clearTurnStartRPCID(threadID string, rpcID int64) {
	var cancelFn context.CancelFunc
	updated := false
	d.mu.Lock()
	if cur, exists := d.threads[threadID]; exists && cur.turnStartRPCID == rpcID {
		cur.turnStartRPCID = 0
		cancelFn = cur.turnStartCancel
		cur.turnStartCancel = nil
		updated = true
	}
	d.mu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
	if updated {
		d.syncLatestThreadMeta(threadID)
	}
}

func (d *CodexDriver) clearTurnStartingOnError(threadID string, rpcID int64) {
	var finishPending bool
	var cb DriverCallbacks
	var cancelFn context.CancelFunc
	updated := false
	d.mu.Lock()
	if cur, exists := d.threads[threadID]; exists && cur.activeTurnID == "" && (rpcID == 0 || cur.turnStartRPCID == rpcID) {
		cur.turnActive = false
		cur.turnStartRPCID = 0
		cur.activeTurnSnapshot = nil
		cancelFn = cur.turnStartCancel
		cur.turnStartCancel = nil
		if cur.pendingCancel {
			cur.pendingCancel = false
			finishPending = true
			cb = d.cb
		}
		updated = true
	}
	d.mu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
	if updated {
		d.syncLatestThreadMeta(threadID)
	}
	if finishPending && cb.OnTurnFinished != nil {
		cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: threadID}, protocol.TurnOutcome{
			State:      "cancelled",
			StopReason: "cancelled",
		})
	}
}

func (d *CodexDriver) setActiveTurnID(threadID, turnID string) {
	d.setActiveTurnIDForRPC(threadID, turnID, 0)
}

func (d *CodexDriver) setActiveTurnIDForRPC(threadID, turnID string, expectedRPCID int64) {
	var interruptConn *jsonrpcConn
	var notifyStarted bool
	var cb DriverCallbacks
	var cancelFn context.CancelFunc
	updated := false
	d.mu.Lock()
	if cur, exists := d.threads[threadID]; exists {
		if expectedRPCID > 0 && cur.turnStartRPCID != expectedRPCID {
			d.mu.Unlock()
			return
		}
		cur.turnStartRPCID = 0
		cancelFn = cur.turnStartCancel
		cur.turnStartCancel = nil
		if cur.pendingCancel {
			cur.pendingCancel = false
			cur.cancelledTurnID = turnID
			cur.activeTurnID = ""
			cur.turnActive = false
			cur.activeTurnSnapshot = nil
			interruptConn = d.connForMetaLocked(cur)
		} else if cur.turnActive && (cur.cancelledTurnID == "" || cur.cancelledTurnID != turnID) {
			if cur.activeTurnID != turnID {
				cur.activeTurnID = turnID
				notifyStarted = true
				cb = d.cb
			}
		}
		updated = true
	}
	d.mu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
	if updated {
		d.syncLatestThreadMeta(threadID)
	}
	if notifyStarted && cb.OnTurnStarted != nil {
		cb.OnTurnStarted(SessionKey{AgentType: "codex", SessionID: threadID}, turnID)
	}
	if interruptConn != nil {
		go d.sendTurnInterrupt(interruptConn, threadID, turnID)
	}
}

func (d *CodexDriver) sendTurnInterrupt(conn *jsonrpcConn, threadID, turnID string) {
	cCtx, cancel := context.WithTimeout(d.baseCtx, 5*time.Second)
	defer cancel()
	if err := conn.Call(cCtx, "turn/interrupt", map[string]any{
		"threadId": threadID,
		"turnId":   turnID,
	}, nil); err != nil {
		d.mu.Lock()
		cb := d.cb
		stillCancelled := false
		if cur, ok := d.threads[threadID]; ok && cur.cancelledTurnID == turnID && !cur.turnActive {
			cur.cancelledTurnID = ""
			stillCancelled = true
		}
		d.mu.Unlock()
		if stillCancelled {
			d.syncLatestThreadMeta(threadID)
		}
		if stillCancelled && cb.OnTurnFinished != nil {
			cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: threadID}, protocol.TurnOutcome{
				TurnID:     turnID,
				State:      "cancelled",
				StopReason: "cancelled",
			})
		}
	}
}

func (d *CodexDriver) shouldSuppressTurnNotification(threadID, turnID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	meta, ok := d.threads[threadID]
	if !ok {
		return false
	}
	if meta.pendingCancel || (!meta.turnActive && meta.activeTurnID == "") {
		return true
	}
	if meta.cancelledTurnID != "" && (turnID == "" || meta.cancelledTurnID == turnID) {
		return true
	}
	if turnID != "" && meta.activeTurnID != "" && meta.activeTurnID != turnID {
		return true
	}
	return false
}
