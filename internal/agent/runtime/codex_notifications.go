package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func extractCodexTurnError(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '{' {
		var obj struct {
			Message           string          `json:"message"`
			AdditionalDetails string          `json:"additionalDetails"`
			AdditionalSnake   string          `json:"additional_details"`
			CodexErrorInfo    json.RawMessage `json:"codexErrorInfo"`
		}
		if json.Unmarshal(trimmed, &obj) == nil {
			msg := strings.TrimSpace(obj.Message)
			extra := strings.TrimSpace(firstNonEmpty(obj.AdditionalDetails, obj.AdditionalSnake))
			info := protocol.ExtractSanitizedError(obj.CodexErrorInfo)
			combined := msg
			if extra != "" {
				if combined == "" {
					combined = extra
				} else if !strings.Contains(combined, extra) {
					combined = combined + ": " + extra
				}
			}
			if combined == "" {
				combined = info
			} else if info != "" && !strings.Contains(combined, info) {
				combined = combined + " (" + info + ")"
			}
			if clean := protocol.SanitizeErrorSummary(combined); clean != "" {
				return clean
			}
		}
	}
	return protocol.ExtractSanitizedError(trimmed)
}

func classifyCodexTurnOutcome(turnID, status string, rawErr json.RawMessage, wasCancelled bool) protocol.TurnOutcome {
	normStatus := strings.ToLower(strings.TrimSpace(status))
	errMsg := extractCodexTurnError(rawErr)
	if wasCancelled || normStatus == "cancelled" || normStatus == "canceled" {
		return protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "cancelled",
			StopReason: "cancelled",
		}
	}
	switch normStatus {
	case "", "completed":
		if errMsg != "" {
			return protocol.TurnOutcome{
				TurnID:     turnID,
				State:      "error",
				StopReason: "turn_error",
				Error:      errMsg,
			}
		}
		return protocol.TurnOutcome{
			TurnID: turnID,
			State:  "completed",
		}
	case "interrupted":
		return protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "interrupted",
			StopReason: "interrupted",
			Error:      errMsg,
		}
	case "incomplete", "max_tokens":
		return protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "truncated",
			StopReason: normStatus,
			Error:      errMsg,
		}
	case "failed", "error":
		if errMsg == "" {
			errMsg = "turn failed"
		}
		return protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "error",
			StopReason: normStatus,
			Error:      errMsg,
		}
	default:
		if errMsg == "" {
			errMsg = fmt.Sprintf("turn ended with status %s", normStatus)
		}
		return protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "error",
			StopReason: normStatus,
			Error:      errMsg,
		}
	}
}

func formatCodexCommand(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s)
	}
	var parts []string
	if json.Unmarshal(trimmed, &parts) == nil {
		clean := make([]string, 0, len(parts))
		for _, part := range parts {
			if t := strings.TrimSpace(part); t != "" {
				clean = append(clean, t)
			}
		}
		return strings.Join(clean, " ")
	}
	return ""
}

func (d *CodexDriver) handleNotification(method string, params json.RawMessage) {
	d.mu.Lock()
	cb := d.cb
	d.mu.Unlock()

	switch method {
	case "item/agentMessage/delta":
		var p struct {
			ThreadID string `json:"threadId"`
			TurnID   string `json:"turnId"`
			ItemID   string `json:"itemId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) == nil && p.ThreadID != "" && p.Delta != "" {
			if d.shouldSuppressTurnNotification(p.ThreadID, p.TurnID) {
				return
			}
			if cb.OnContentDelta != nil {
				cb.OnContentDelta(SessionKey{AgentType: "codex", SessionID: p.ThreadID}, p.TurnID, strings.TrimSpace(p.ItemID), p.Delta)
			}
		}

	case "item/started":
		var p struct {
			ThreadID string `json:"threadId"`
			TurnID   string `json:"turnId"`
			Item     struct {
				ID      string          `json:"id"`
				Type    string          `json:"type"`
				Command json.RawMessage `json:"command"`
			} `json:"item"`
		}
		if json.Unmarshal(params, &p) == nil && p.ThreadID != "" {
			if d.shouldSuppressTurnNotification(p.ThreadID, p.TurnID) {
				return
			}
			key := SessionKey{AgentType: "codex", SessionID: p.ThreadID}
			itemID := strings.TrimSpace(p.Item.ID)
			switch p.Item.Type {
			case "commandExecution":
				if cb.OnSegmentBoundary != nil {
					cb.OnSegmentBoundary(key, p.TurnID, itemID, "tool_call")
				}
				if cb.OnActivity != nil {
					label := "Running command..."
					if cmd := formatCodexCommand(p.Item.Command); cmd != "" {
						if len([]rune(cmd)) > 64 {
							cmd = string([]rune(cmd)[:64]) + "..."
						}
						label = "Running: " + cmd
					}
					cb.OnActivity(key, protocol.LiveActivity{Phase: "tool", Label: label})
				}
			case "fileChange":
				if cb.OnSegmentBoundary != nil {
					cb.OnSegmentBoundary(key, p.TurnID, itemID, "tool_call")
				}
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "tool", Label: "Editing files..."})
				}
			case "reasoning":
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking..."})
				}
			case "mcpToolCall":
				if cb.OnSegmentBoundary != nil {
					cb.OnSegmentBoundary(key, p.TurnID, itemID, "tool_call")
				}
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "tool", Label: "Calling tool..."})
				}
			case "contextCompaction":
				if cb.OnSegmentBoundary != nil {
					cb.OnSegmentBoundary(key, p.TurnID, itemID, "tool_call")
				}
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Compacting context..."})
				}
			case "enteredReviewMode":
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Running code review..."})
				}
			}
		}

	case "item/completed":
		var p struct {
			ThreadID string `json:"threadId"`
			TurnID   string `json:"turnId"`
			Item     struct {
				ID   string `json:"id"`
				Type string `json:"type"`
			} `json:"item"`
		}
		if json.Unmarshal(params, &p) == nil && p.ThreadID != "" {
			if d.shouldSuppressTurnNotification(p.ThreadID, p.TurnID) {
				return
			}
			key := SessionKey{AgentType: "codex", SessionID: p.ThreadID}
			switch p.Item.Type {
			case "agentMessage":
				if cb.OnSegmentBoundary != nil {
					cb.OnSegmentBoundary(key, p.TurnID, strings.TrimSpace(p.Item.ID), "item_completed")
				}
			case "commandExecution", "fileChange", "mcpToolCall", "enteredReviewMode":
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking..."})
				}
			case "contextCompaction":
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking..."})
				}
				if cb.OnContextTelemetry != nil {
					cb.OnContextTelemetry(key, ContextTelemetry{Compacted: true})
				}
			}
		}

	case "thread/tokenUsage/updated":
		type tokenUsageBucket struct {
			InputTokens      json.RawMessage `json:"inputTokens"`
			InputTokensSnake json.RawMessage `json:"input_tokens"`
			TotalTokens      json.RawMessage `json:"totalTokens"`
			TotalTokensSnake json.RawMessage `json:"total_tokens"`
		}
		type tokenUsagePayload struct {
			ModelContextWindow      json.RawMessage  `json:"modelContextWindow"`
			ModelContextWindowSnake json.RawMessage  `json:"model_context_window"`
			ContextWindow           json.RawMessage  `json:"contextWindow"`
			ContextWindowSnake      json.RawMessage  `json:"context_window"`
			Last                    tokenUsageBucket `json:"last"`
			Total                   tokenUsageBucket `json:"total"`
		}
		var p struct {
			ThreadID        string          `json:"threadId"`
			ThreadIDSnake   string          `json:"thread_id"`
			TokenUsage      json.RawMessage `json:"tokenUsage"`
			TokenUsageSnake json.RawMessage `json:"token_usage"`
		}
		if json.Unmarshal(params, &p) == nil {
			tid := strings.TrimSpace(firstNonEmpty(p.ThreadID, p.ThreadIDSnake))
			rawTU := firstPresentJSONRaw(p.TokenUsage, p.TokenUsageSnake)
			var tu tokenUsagePayload
			if tid != "" && len(rawTU) > 0 && cb.OnContextTelemetry != nil && json.Unmarshal(rawTU, &tu) == nil {
				inputTokens := firstValidContextTelemetryJSONNumber(
					tu.Last.InputTokens,
					tu.Last.InputTokensSnake,
					tu.Last.TotalTokens,
					tu.Last.TotalTokensSnake,
					tu.Total.InputTokens,
					tu.Total.InputTokensSnake,
					tu.Total.TotalTokens,
					tu.Total.TotalTokensSnake,
				)
				ctxWindow := firstValidContextTelemetryJSONNumber(
					tu.ModelContextWindow,
					tu.ModelContextWindowSnake,
					tu.ContextWindow,
					tu.ContextWindowSnake,
				)
				if inputTokens > 0 || ctxWindow > 0 {
					cb.OnContextTelemetry(SessionKey{AgentType: "codex", SessionID: tid}, ContextTelemetry{
						InputTokens:   inputTokens,
						ContextWindow: ctxWindow,
					})
				}
			}
		}

	case "turn/started":
		var p struct {
			ThreadID string `json:"threadId"`
			Turn     struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &p) == nil && p.ThreadID != "" {
			var interruptConn *jsonrpcConn
			var notifyStarted bool
			var turnStartCancelFn context.CancelFunc
			updated := false
			d.mu.Lock()
			if cur, ok := d.threads[p.ThreadID]; ok && p.Turn.ID != "" {
				cur.turnStartRPCID = 0
				turnStartCancelFn = cur.turnStartCancel
				cur.turnStartCancel = nil
				if cur.pendingCancel {
					cur.pendingCancel = false
					cur.cancelledTurnID = p.Turn.ID
					cur.activeTurnID = ""
					cur.turnActive = false
					cur.activeTurnSnapshot = nil
					interruptConn = d.connForMetaLocked(cur)
				} else if cur.cancelledTurnID != p.Turn.ID {
					prevTurnID := cur.activeTurnID
					cur.turnActive = true
					cur.activeTurnID = p.Turn.ID
					cur.cancelledTurnID = ""
					notifyStarted = prevTurnID != p.Turn.ID
				}
				updated = true
			}
			d.mu.Unlock()
			if turnStartCancelFn != nil {
				turnStartCancelFn()
			}
			if updated {
				d.syncLatestThreadMeta(p.ThreadID)
			}
			if notifyStarted && cb.OnTurnStarted != nil {
				cb.OnTurnStarted(SessionKey{AgentType: "codex", SessionID: p.ThreadID}, p.Turn.ID)
			}
			if interruptConn != nil {
				go d.sendTurnInterrupt(interruptConn, p.ThreadID, p.Turn.ID)
			}
		}

	case "error":
		var p struct {
			ThreadID       string          `json:"threadId"`
			ThreadIDSnake  string          `json:"thread_id"`
			TurnID         string          `json:"turnId"`
			TurnIDSnake    string          `json:"turn_id"`
			WillRetry      *bool           `json:"willRetry"`
			WillRetrySnake *bool           `json:"will_retry"`
			Message        string          `json:"message"`
			Error          json.RawMessage `json:"error"`
		}
		if json.Unmarshal(params, &p) == nil && cb.OnActivity != nil {
			tid := strings.TrimSpace(firstNonEmpty(p.ThreadID, p.ThreadIDSnake))
			if tid == "" {
				return
			}
			if d.shouldSuppressTurnNotification(tid, strings.TrimSpace(firstNonEmpty(p.TurnID, p.TurnIDSnake))) {
				return
			}
			willRetry := false
			if p.WillRetry != nil {
				willRetry = *p.WillRetry
			} else if p.WillRetrySnake != nil {
				willRetry = *p.WillRetrySnake
			}
			detail := protocol.ExtractSanitizedError(p.Error, p.Message)
			phase := "error"
			label := detail
			if willRetry {
				phase = "retrying"
				label = formatRetryActivityLabel(detail)
			} else if label == "" {
				label = "Agent encountered an error"
			}
			cb.OnActivity(SessionKey{AgentType: "codex", SessionID: tid}, protocol.LiveActivity{
				Phase: phase,
				Label: label,
			})
		}

	case "turn/completed":
		var p struct {
			ThreadID      string `json:"threadId"`
			ThreadIDSnake string `json:"thread_id"`
			Turn          struct {
				ID     string          `json:"id"`
				Status string          `json:"status"`
				Error  json.RawMessage `json:"error"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &p) == nil {
			tid := strings.TrimSpace(firstNonEmpty(p.ThreadID, p.ThreadIDSnake))
			if tid == "" {
				return
			}
			turnID := strings.TrimSpace(p.Turn.ID)
			updated := false
			d.mu.Lock()
			wasCancelled := false
			isCurrent := false
			if cur, ok := d.threads[tid]; ok {
				isCurrent = cur.activeTurnID == "" || turnID == "" || cur.activeTurnID == turnID
				if !isCurrent {
					if cur.cancelledTurnID != "" && cur.cancelledTurnID == turnID {
						cur.cancelledTurnID = ""
						updated = true
					}
				} else {
					if cur.pendingCancel {
						wasCancelled = true
						cur.pendingCancel = false
						cur.cancelledTurnID = ""
					} else if cur.cancelledTurnID != "" && (turnID == "" || cur.cancelledTurnID == turnID) {
						wasCancelled = true
						cur.cancelledTurnID = ""
					}
					cur.activeTurnID = ""
					cur.turnActive = false
					cur.turnStartRPCID = 0
					cur.activeTurnSnapshot = nil
					if cur.turnStartCancel != nil {
						cur.turnStartCancel()
						cur.turnStartCancel = nil
					}
					updated = true
				}
			}
			d.mu.Unlock()
			if updated {
				d.syncLatestThreadMeta(tid)
			}
			if !isCurrent {
				return
			}
			if cb.OnTurnFinished != nil {
				outcome := classifyCodexTurnOutcome(turnID, p.Turn.Status, p.Turn.Error, wasCancelled)
				cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: tid}, outcome)
			}
		}

	case "turn/failed":
		var p struct {
			ThreadID      string          `json:"threadId"`
			ThreadIDSnake string          `json:"thread_id"`
			TurnID        string          `json:"turnId"`
			TurnIDSnake   string          `json:"turn_id"`
			Message       string          `json:"message"`
			Reason        string          `json:"reason"`
			Error         json.RawMessage `json:"error"`
			Turn          struct {
				ID    string          `json:"id"`
				Error json.RawMessage `json:"error"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &p) == nil {
			tid := strings.TrimSpace(firstNonEmpty(p.ThreadID, p.ThreadIDSnake))
			if tid == "" {
				return
			}
			turnID := strings.TrimSpace(firstNonEmpty(p.Turn.ID, p.TurnID, p.TurnIDSnake))
			updated := false
			d.mu.Lock()
			wasCancelled := false
			isCurrent := false
			if cur, ok := d.threads[tid]; ok {
				isCurrent = cur.activeTurnID == "" || turnID == "" || cur.activeTurnID == turnID
				if !isCurrent {
					if cur.cancelledTurnID != "" && cur.cancelledTurnID == turnID {
						cur.cancelledTurnID = ""
						updated = true
					}
				} else {
					if cur.pendingCancel {
						wasCancelled = true
						cur.pendingCancel = false
						cur.cancelledTurnID = ""
					} else if cur.cancelledTurnID != "" && (turnID == "" || cur.cancelledTurnID == turnID) {
						wasCancelled = true
						cur.cancelledTurnID = ""
					}
					cur.activeTurnID = ""
					cur.turnActive = false
					cur.turnStartRPCID = 0
					cur.activeTurnSnapshot = nil
					if cur.turnStartCancel != nil {
						cur.turnStartCancel()
						cur.turnStartCancel = nil
					}
					updated = true
				}
			}
			d.mu.Unlock()
			if updated {
				d.syncLatestThreadMeta(tid)
			}
			if !isCurrent {
				return
			}
			if cb.OnTurnFinished != nil {
				if wasCancelled {
					cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: tid}, protocol.TurnOutcome{
						TurnID:     turnID,
						State:      "cancelled",
						StopReason: "cancelled",
					})
					return
				}
				errMsg := firstNonEmpty(
					extractCodexTurnError(p.Turn.Error),
					extractCodexTurnError(p.Error),
					protocol.ExtractSanitizedError(nil, p.Message, p.Reason),
					"turn failed",
				)
				cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: tid}, protocol.TurnOutcome{
					TurnID:     turnID,
					State:      "error",
					StopReason: "turn_failed",
					Error:      errMsg,
				})
			}
		}
	}
}
