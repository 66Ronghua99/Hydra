package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

func (d *ACPDriver) SendPrompt(ctx context.Context, sessionID string, input PromptInput, _ *ConfigPatch, policy config.CLIPolicy) error {
	if !input.HasContent() {
		return fmt.Errorf("prompt text or attachments required")
	}

	// Serialize UpsertSession + session/prompt write against Detach() so we never
	// persist a phantom ActiveTurn=true without writing session/prompt to stdin.
	d.detachMu.RLock()
	defer d.detachMu.RUnlock()

	turnID := uuid.NewString()
	d.mu.Lock()
	if d.detached {
		d.mu.Unlock()
		return fmt.Errorf("acp driver detached")
	}
	meta, ok := d.sessions[sessionID]
	if !ok {
		d.mu.Unlock()
		return fmt.Errorf("acp session %q not open", sessionID)
	}
	conn := meta.conn
	if conn == nil {
		d.mu.Unlock()
		return fmt.Errorf("acp session %q has no active connection", sessionID)
	}
	if conn.IsDetached() {
		d.mu.Unlock()
		return fmt.Errorf("acp connection for session %q detached", sessionID)
	}
	select {
	case <-conn.Done():
		d.mu.Unlock()
		return fmt.Errorf("acp connection for session %q exited", sessionID)
	default:
	}
	if entry := d.conns[acpConnKey{dirKey: meta.appDataDir, botBroker: meta.botBroker}]; entry != nil && entry.conn == conn {
		entry.lastUsedAt = time.Now()
	}
	var caps *protocol.PromptCapabilities
	if d.promptCaps != nil {
		cp := *d.promptCaps
		caps = &cp
	}
	if len(input.Images) > 0 && caps != nil && !caps.Image {
		d.mu.Unlock()
		return fmt.Errorf("%s acp does not support image attachments", d.opts.AgentType)
	}
	rpcID := conn.NextID()
	if meta.turnCancel != nil {
		meta.turnCancel()
	}
	turnCtx, turnCancel := context.WithCancel(d.baseCtx)
	meta.forkUnowned = false
	meta.activeTurn = true
	meta.turnID = turnID
	meta.promptRPCID = rpcID
	meta.turnCancel = turnCancel
	meta.cancelledTurnID = ""
	meta.lastToolCallID = ""
	meta.lastRetryLabel = ""
	meta.activeTurnSnapshot = nil
	cb := d.cb
	d.mu.Unlock()

	// Persist activeTurn + promptRPCID BEFORE writing session/prompt to broker stdin so
	// a mid-turn restart can always re-register the pending JSON-RPC call.
	d.syncLatestSessionMeta(sessionID)

	promptBlocks := buildACPPromptBlocks(input, caps)
	params := map[string]any{
		"sessionId": sessionID,
		"prompt":    promptBlocks,
	}
	ch, cleanup, err := conn.sendRequestWithID(rpcID, "session/prompt", params)
	if err != nil {
		turnCancel()
		d.mu.Lock()
		if cur, exists := d.sessions[sessionID]; exists && cur.turnID == turnID {
			cur.activeTurn = false
			cur.promptRPCID = 0
			cur.turnCancel = nil
			cur.activeTurnSnapshot = nil
		}
		d.mu.Unlock()
		if !conn.IsDetached() && !d.isDetached() {
			d.syncLatestSessionMeta(sessionID)
		}
		return err
	}

	if cb.OnTurnStarted != nil {
		cb.OnTurnStarted(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, turnID)
	}

	// ACP session/prompt blocks until the turn finishes; wait asynchronously so SendPrompt RPC returns immediately.
	go d.waitPromptResponse(turnCtx, conn, sessionID, turnID, ch, cleanup)
	return nil
}

func (d *ACPDriver) finishACPTurn(sessionID, turnID string, promptRes json.RawMessage, callErr error) {
	d.mu.Lock()
	if d.detached {
		d.mu.Unlock()
		return
	}
	isCurrent := false
	wasCancelled := false
	if cur, exists := d.sessions[sessionID]; exists && cur.turnID == turnID {
		cur.activeTurn = false
		cur.promptRPCID = 0
		cur.lastToolCallID = ""
		cur.activeTurnSnapshot = nil
		if cur.turnCancel != nil {
			cur.turnCancel()
			cur.turnCancel = nil
		}
		isCurrent = true
		wasCancelled = cur.cancelledTurnID == turnID
	}
	cb := d.cb
	d.mu.Unlock()

	if isCurrent {
		d.syncLatestSessionMeta(sessionID)
	}

	if isCurrent && cb.OnTurnFinished != nil {
		outcome := classifyACPPromptOutcome(turnID, promptRes, callErr, wasCancelled)
		cb.OnTurnFinished(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, outcome)
	}
}

func (d *ACPDriver) waitPromptResponse(turnCtx context.Context, conn *jsonrpcConn, sessionID, turnID string, ch <-chan rpcEnvelope, cleanup func()) {
	defer cleanup()
	var promptRes json.RawMessage
	var callErr error
	select {
	case env, ok := <-ch:
		if !ok {
			if conn.IsDetached() || d.isDetached() {
				return
			}
			if tail := conn.StderrTail(); tail != "" {
				callErr = fmt.Errorf("session/prompt failed: process exited (%s)", tail)
			} else {
				callErr = fmt.Errorf("session/prompt failed: process exited")
			}
		} else if env.Error != nil {
			callErr = env.Error
		} else {
			promptRes = env.Result
		}
	case <-conn.Done():
		if conn.IsDetached() || d.isDetached() {
			return
		}
		if tail := conn.StderrTail(); tail != "" {
			callErr = fmt.Errorf("session/prompt failed: process exited (%s)", tail)
		} else {
			callErr = fmt.Errorf("session/prompt failed: process exited")
		}
	case <-turnCtx.Done():
		return
	case <-d.baseCtx.Done():
		return
	}
	if conn.IsDetached() || d.isDetached() {
		return
	}
	d.finishACPTurn(sessionID, turnID, promptRes, callErr)
}

func buildACPPromptBlocks(input PromptInput, caps *protocol.PromptCapabilities) []map[string]any {
	blocks := make([]map[string]any, 0, 1+len(input.Images)+len(input.Files))
	if strings.TrimSpace(input.Text) != "" {
		blocks = append(blocks, map[string]any{
			"type": "text",
			"text": input.Text,
		})
	}
	for _, img := range input.Images {
		blocks = append(blocks, map[string]any{
			"type":     "image",
			"mimeType": img.MIMEType,
			"data":     img.DataBase64,
		})
	}
	allowEmbed := caps == nil || caps.EmbeddedContext
	for _, f := range input.Files {
		if f.Mode == "embedded" && allowEmbed {
			blocks = append(blocks, map[string]any{
				"type": "resource",
				"resource": map[string]any{
					"uri":      f.URI,
					"mimeType": f.MIMEType,
					"text":     f.Content,
				},
			})
		} else {
			blocks = append(blocks, map[string]any{
				"type":     "resource_link",
				"uri":      f.URI,
				"name":     f.RelPath,
				"mimeType": f.MIMEType,
			})
		}
	}
	return blocks
}

func (d *ACPDriver) RespondInteraction(_ context.Context, _ string, resp InteractionResponse) error {
	d.mu.Lock()
	pr, ok := d.pending[resp.InteractionID]
	if ok {
		delete(d.pending, resp.InteractionID)
	}
	d.mu.Unlock()
	if !ok {
		return fmt.Errorf("interaction %q not pending", resp.InteractionID)
	}
	select {
	case pr.ch <- resp:
		return nil
	default:
		return fmt.Errorf("interaction %q already answered", resp.InteractionID)
	}
}

func (d *ACPDriver) CancelTurn(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	meta := d.sessions[sessionID]
	var conn *jsonrpcConn
	if meta != nil {
		conn = meta.conn
	}
	if conn == nil {
		if def := d.conns[acpConnKey{}]; def != nil {
			conn = def.conn
		}
	}
	hasActiveTurn := meta != nil && meta.activeTurn
	if hasActiveTurn {
		meta.cancelledTurnID = meta.turnID
	}
	for id, pr := range d.pending {
		if pr.sessionID == sessionID {
			delete(d.pending, id)
			close(pr.ch)
		}
	}
	cb := d.cb
	d.mu.Unlock()
	if hasActiveTurn {
		d.syncLatestSessionMeta(sessionID)
	}
	if conn == nil || !hasActiveTurn {
		if cb.OnTurnFinished != nil {
			cb.OnTurnFinished(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, protocol.TurnOutcome{
				State:      "cancelled",
				StopReason: "cancelled",
			})
		}
		return nil
	}
	// ACP session/cancel is a notification.
	return conn.Notify("session/cancel", map[string]any{"sessionId": sessionID})
}
