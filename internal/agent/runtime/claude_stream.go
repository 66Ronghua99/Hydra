package runtime

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *ClaudeDriver) readStdoutLoop(sess *claudeSession, proc *claudeProcess, stdout io.Reader) {
	reader := bufio.NewReaderSize(stdout, 64*1024)
	for {
		line, err := readLineCapped(reader, claudeMaxLineBytes)
		if len(line) > 0 {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 {
				d.handleInboundLine(sess, proc, trimmed)
			}
		}
		if err != nil {
			return
		}
	}
}

func readLineCapped(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	oversized := false
	for {
		chunk, err := r.ReadSlice('\n')
		if !oversized {
			if len(buf)+len(chunk) > maxBytes {
				oversized = true
				buf = nil
			} else if len(chunk) > 0 {
				buf = append(buf, chunk...)
			}
		}
		if err == nil {
			if oversized {
				return nil, nil
			}
			return buf, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if oversized {
			return nil, err
		}
		return buf, err
	}
}

func (d *ClaudeDriver) handleInboundLine(sess *claudeSession, proc *claudeProcess, raw []byte) {
	if d.isDetached() || proc.isBrokerDetached() {
		return
	}
	var envelope struct {
		Type          string          `json:"type"`
		Subtype       string          `json:"subtype"`
		SessionID     string          `json:"session_id"`
		Model         string          `json:"model"`
		SlashCommands []string        `json:"slash_commands"`
		Event         json.RawMessage `json:"event"`
		Message       json.RawMessage `json:"message"`
		Result        string          `json:"result"`
		IsError       bool            `json:"is_error"`
		StopReason    string          `json:"stop_reason"`
		Errors        []string        `json:"errors"`
		Usage         json.RawMessage `json:"usage"`
		RequestID     string          `json:"request_id"`
		Request       json.RawMessage `json:"request"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return
	}

	key := SessionKey{AgentType: "claude", SessionID: sess.sessionID}
	cb := d.callbacks()

	switch strings.ToLower(strings.TrimSpace(envelope.Type)) {
	case "system":
		if strings.EqualFold(envelope.Subtype, "init") {
			d.mu.Lock()
			if m := strings.TrimSpace(envelope.Model); m != "" {
				sess.model = m
			}
			if len(envelope.SlashCommands) > 0 {
				cmds := make([]protocol.SlashCommand, 0, len(envelope.SlashCommands))
				for _, name := range envelope.SlashCommands {
					n := strings.TrimPrefix(strings.TrimSpace(name), "/")
					if n != "" {
						cmds = append(cmds, protocol.SlashCommand{Name: n, Kind: "command"})
					}
				}
				sess.commands = cmds
			}
			sess.config = buildClaudeConfigState(sess)
			cfgCopy := sess.config
			cmdsCopy := append([]protocol.SlashCommand(nil), sess.commands...)
			d.mu.Unlock()
			if proc.isBrokerBacked() {
				d.syncLatestSessionMeta(sess.sessionID)
			}
			if cb.OnConfigChanged != nil {
				cb.OnConfigChanged(key, cfgCopy)
			}
			if len(cmdsCopy) > 0 && cb.OnCommandsChanged != nil {
				cb.OnCommandsChanged(key, cmdsCopy)
			}
		}

	case "stream_event":
		d.handleStreamEvent(sess, key, cb, envelope.Event)

	case "assistant":
		d.handleAssistantEvent(sess, key, cb, envelope.Message)

	case "result":
		d.emitUsageTelemetry(key, cb, envelope.Usage)
		d.mu.Lock()
		turnID := sess.turnID
		sawText := sess.sawStreamText
		segID := sess.currentSegmentID
		wasCancelled := sess.cancelRequested
		circuitReason := sess.circuitBrokenReason
		sess.turnActive = false
		sess.lastUsedAt = time.Now()
		sess.cancelRequested = false
		sess.activeTurnSnapshot = nil
		d.mu.Unlock()

		if proc.isBrokerBacked() {
			d.syncLatestSessionMeta(sess.sessionID)
		}

		if !sawText && !envelope.IsError && strings.TrimSpace(envelope.Result) != "" && cb.OnContentDelta != nil {
			cb.OnContentDelta(key, turnID, segID, envelope.Result)
		}

		outcome := protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "completed",
			StopReason: strings.TrimSpace(envelope.StopReason),
			OccurredAt: time.Now().Unix(),
		}
		switch {
		case circuitReason != "":
			outcome.State = "error"
			outcome.Error = circuitReason
		case wasCancelled:
			outcome.State = "cancelled"
			outcome.StopReason = "cancelled"
		case envelope.IsError || strings.HasPrefix(strings.ToLower(envelope.Subtype), "error"):
			outcome.State = "error"
			errText := strings.TrimSpace(envelope.Result)
			if errText == "" && len(envelope.Errors) > 0 {
				errText = strings.Join(envelope.Errors, "; ")
			}
			if errText == "" {
				errText = "claude turn failed"
			}
			outcome.Error = errText
		}
		if cb.OnActivity != nil {
			cb.OnActivity(key, protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: time.Now().Unix()})
		}
		if cb.OnTurnFinished != nil {
			cb.OnTurnFinished(key, outcome)
		}

	case "control_request":
		d.handleControlRequest(sess, proc, key, cb, envelope.RequestID, envelope.Request)
	}
}

func (d *ClaudeDriver) handleStreamEvent(sess *claudeSession, key SessionKey, cb DriverCallbacks, raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	var ev struct {
		Type         string `json:"type"`
		ContentBlock struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"content_block"`
		Delta struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Thinking string `json:"thinking"`
		} `json:"delta"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil {
		return
	}

	now := time.Now().Unix()
	switch ev.Type {
	case "content_block_start":
		switch ev.ContentBlock.Type {
		case "thinking":
			if cb.OnActivity != nil {
				cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking...", UpdatedAt: now})
			}
		case "tool_use":
			label := "Using tool"
			if n := strings.TrimSpace(ev.ContentBlock.Name); n != "" {
				label = "Using " + n
			}
			if cb.OnActivity != nil {
				cb.OnActivity(key, protocol.LiveActivity{Phase: "tool", Label: label, UpdatedAt: now})
			}
		case "text":
			d.mu.Lock()
			sess.inTextBlock = true
			d.mu.Unlock()
		}

	case "content_block_delta":
		switch ev.Delta.Type {
		case "text_delta":
			if ev.Delta.Text != "" {
				d.mu.Lock()
				sess.sawStreamText = true
				turnID := sess.turnID
				segID := sess.currentSegmentID
				d.mu.Unlock()
				if cb.OnContentDelta != nil {
					cb.OnContentDelta(key, turnID, segID, ev.Delta.Text)
				}
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "streaming", Label: "Responding...", UpdatedAt: now})
				}
			}
		case "thinking_delta":
			// Strictly keep thinking out of assistant Markdown; surface only as LiveActivity.
			if cb.OnActivity != nil {
				cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking...", UpdatedAt: now})
			}
		}

	case "content_block_stop":
		d.mu.Lock()
		wasText := sess.inTextBlock
		sess.inTextBlock = false
		turnID := sess.turnID
		segID := sess.currentSegmentID
		d.mu.Unlock()
		if wasText && cb.OnSegmentBoundary != nil {
			cb.OnSegmentBoundary(key, turnID, segID, "block_stop")
		}
	}
}

func (d *ClaudeDriver) handleAssistantEvent(sess *claudeSession, key SessionKey, cb DriverCallbacks, raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	var msg struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage json.RawMessage `json:"usage"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}
	d.emitUsageTelemetry(key, cb, msg.Usage)

	d.mu.Lock()
	sawText := sess.sawStreamText
	turnID := sess.turnID
	segID := sess.currentSegmentID
	d.mu.Unlock()

	if !sawText {
		var parts []string
		for _, b := range msg.Content {
			if strings.EqualFold(strings.TrimSpace(b.Type), "text") && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, b.Text)
			}
		}
		if len(parts) > 0 {
			d.mu.Lock()
			sess.sawStreamText = true
			d.mu.Unlock()
			if cb.OnContentDelta != nil {
				cb.OnContentDelta(key, turnID, segID, strings.Join(parts, "\n\n"))
			}
		}
	}
}

func (d *ClaudeDriver) emitUsageTelemetry(key SessionKey, cb DriverCallbacks, rawUsage json.RawMessage) {
	if len(rawUsage) == 0 || cb.OnContextTelemetry == nil {
		return
	}
	var u struct {
		InputTokens              json.RawMessage `json:"input_tokens"`
		CacheReadInputTokens     json.RawMessage `json:"cache_read_input_tokens"`
		CacheCreationInputTokens json.RawMessage `json:"cache_creation_input_tokens"`
	}
	if err := json.Unmarshal(rawUsage, &u); err != nil {
		return
	}
	totalInput := SanitizeContextTelemetryJSONNumber(u.InputTokens) +
		SanitizeContextTelemetryJSONNumber(u.CacheReadInputTokens) +
		SanitizeContextTelemetryJSONNumber(u.CacheCreationInputTokens)
	if totalInput > 0 {
		cb.OnContextTelemetry(key, ContextTelemetry{
			InputTokens: SanitizeContextTelemetryInt(totalInput),
		})
	}
}
